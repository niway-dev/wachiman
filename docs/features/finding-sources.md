---
title: Finding sources
description: Every finding records the calls that produced it (call, provider, model), assigned by the engine; deduplication keeps their union and breaks severity ties by confidence, then by the narrower call.
lastVerified: 2026-12-12
paths:
  - src/finding-sources.ts
---

## What it does

Each finding carries a list of sources: which call produced it, on which provider and model. A research run
can then count each K9 unit's catches and unmatched findings from the [local store](local-store.md) index
instead of from logs, a repository's own prompt can have its findings marked in the comment, and a later
measurement can test whether two calls agreeing predicts a correct finding. Sources are data: the reader of
a comment sees only the own-prompt mark. Sources never drop, rank or reprioritise a finding, and the turn,
prompt text and cost per finding are not recorded. Batching and deduplication as a whole are in
[review core](review-core.md); the context and history are in the
[record](../research/2026-12-12-finding-sources-record.md).

## How it works

1. When the engine reads a call's output it stamps every finding with that call's source (`stampSource`,
   `callSource` in `src/engine.ts`).
2. Deduplication (`dedupeFindings`) keeps one finding per path, line and topic. The kept finding carries the
   union of every merged finding's sources, in the order they arrived (`unionSources`); no input is changed.
   Every pass does so, including those after the confidence rule and after verification. A batch retry is the
   same call: its findings carry the first attempt's source.
3. The result `/2` carries the sources per finding; the run files hold `/2`, and the SQLite index built from
   them has a `finding_sources` table (one row per call at the finding's latest sighting).
4. The comment marks only findings from a repository's own prompt, with `📝 Own prompt`
   (`OWN_PROMPT_MARK`, `src/review-format/render.ts`).

## Contracts

- **A source is call, provider and model.** `FindingCall` is `patrol`, `patrol-v2` (the default Patrol v2
  review call), `prompt` (a repository's own prompt; a patrol call whose task the repository's text replaced
  is `prompt`, so such a review has no `patrol` source), `k9:<unit id>`, `squad:<id>` (an
  [adaptive squad](adaptive-squad.md) specialist), or `engine` (a finding built with no model call, such as
  the notice that a pull request edits a decision record, `adrNotices`; it has no provider or model). The
  list is never empty for a finding produced since sources exist.
- **A K9 finding names what answered:** a unit run on [Codex](codex-provider.md) is stamped with Codex's
  provider and model; one that fell back to the primary is stamped with the primary.
- **The verifier is not a source:** it judges findings, and its verdict has its own fields.
- **The tie order, transitive:** severity first; on a tie the more confident finding (a model finding with no
  confidence counts as `medium`, an engine notice as `high`); then the narrower call (K9 unit, then own
  prompt, then engine notice, then everything else: `patrol`, `patrol-v2`, `squad:*`), judged by the kept
  finding's own source, never by the sources it collected; then the first arrived.
- **Formats:** an optional field of `ResultFindingV2`; `/1` leaves it out (`toResultV1`, as it does `mode`
  and the risk map). The change is additive: a reader that ignores unknown fields is unaffected. The index is
  schema version 4 (`src/store/index.ts`); a run file from before sources is indexed with one empty source.

## Decisions

- **The engine assigns the source; the model never supplies it.** The source is not in the schema sent to
  the model, so a model can neither claim nor see one, the same rule as
  [finding priority](finding-priority.md#decisions). *Rejected:* asking the model to name its source (a call
  knows only its own task, and text in the reviewed code could make it claim another); recording the source
  per call only in the usage log (it has a label per call, but does not link a call to a finding and is not
  part of the result or the index). *Reopen when:* one review uses more than one provider and provider plus
  model per source prove too coarse or too fine to compare them (local K9 units on Codex already do this).
- **Deduplication keeps one finding and the union of sources.** *Rejected:* keeping both findings (the reader
  sees the same defect twice, which deduplication exists to prevent). *Reopen when:* findings get a
  persistent identity across reviews that makes path, line and topic the wrong key to merge sources on.
- **A severity tie goes to the more confident finding, then the narrower call.** The confidence rule turns a
  low-confidence `fix` into a question, so a low-confidence K9 finding replacing a surer patrol finding
  would hand the author a question where the review was sure. A K9 unit follows the change into the code it
  calls, so on the same key its text is usually the deeper one; the engine's notice ranks above the patrol
  call so its fixed wording is not replaced by a paraphrase. Counting an engine notice as high confidence
  keeps the order transitive: an earlier draft that skipped confidence for engine notices made three findings
  on one key a cycle. This is the one deduplication change; matching is untouched.
  *Reopen when (proposed):* a squad specialist's finding loses ties it should win (see the record's
  [open questions](../research/2026-12-12-finding-sources-record.md#status-unclear-owner-to-confirm)).
- **Only own-prompt findings are marked in the comment.** *Rejected:* showing every source ("patrol" or a unit
  id beside a finding tells the reader nothing they can act on). The footer names the K9 hook only when a
  unit ran ([patrol](patrol.md#contracts)).
- **Agreement changes nothing yet.** Two sources give no higher confidence, priority or rank. *Rejected:*
  raising confidence when two calls agree (not measured, and two calls on one model reading one diff can
  repeat one mistake). *Reopen when:* a measurement shows agreement predicts a correct finding well enough to
  use.

## Gotchas

- The key is still path, line and topic: two calls that describe one defect on different lines stay two
  findings with one source each. Two findings on one line with different topics both stay.
- The index is rebuilt once on the first read after an upgrade that changes its schema version.
- A default finding's call is `patrol-v2`, not `patrol` (`callSource`); a query for `patrol` misses v2
  findings.
