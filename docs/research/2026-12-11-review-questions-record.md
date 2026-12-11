# Review questions: the record behind the decisions

This page keeps the field evidence, the cost figures, the non-goals and the unbuilt investigation
design behind [review questions](../features/review-questions.md): why the engine picks data-path
questions from added lines, and how depth was meant to be added to a broad review.

## The field run behind the data-path questions (2026-11-02)

On seven kaipu-record pull requests that shipped one feature (about 24,000 added lines), Wachiman
found 2 of the 11 real Medium-or-higher bugs on the three pull requests all three bots reviewed;
CodeRabbit found 6 and Pullfrog 4. Auditors traced each miss to the batch that covered the code
([field run](https://github.com/niway-dev/wachiman-benchmarks/blob/main/2026-11-02-field/README.md),
section "What to improve in Wachiman", items 1 to 5). Five patterns recur:

1. A destructive step (`unlink`, `rm`, "clear every other") that does not re-verify its target, or
   whose failure still drops the record that would allow a retry.
2. A read error treated as "empty" and then written back.
3. Two calls in flight at once on the same cache, map or file.
4. A probe, poll or loop whose individual calls are bounded and whose total is not.
5. Cached or deferred state written back over another writer's change.

In each case the batch's summary described the code and approved it. The model had not been asked
the question: the flow questions ask what a new action does, not what a delete is aimed at or what
bounds a wait.

## The A/B of 2026-11-03

On the five batches that held the 10 missed bugs, two runs per arm, Opus 5.5: the questions took the
bugs found at least once from 2 to 7 of 10. Invalid findings stayed at 0, and the cost per batch fell
from $0.59 to $0.52, with fewer turns. The questions were written from the same 10 bugs, so this shows
they reach their targets, not that they generalise
([A/B](https://github.com/niway-dev/wachiman-benchmarks/blob/main/2026-11-03-data-path-questions-ab/README.md)).

## What firing costs

- Asking all five in every batch was rejected partly on cost: v1.4.0's flow questions already raised
  re-review cost from $0.27 to $0.57 on average in the field run, and those apply everywhere. A batch
  with no delete, no persisted write and no wait gains nothing from these questions.
- A batch that shows a pattern pays for the section (up to 120 words per question). On the
  kaipu-record data pull requests, 12 of 35 batches fired, with 430 words on average (192 to 687),
  which is 1.4 % of all the prompt characters those pull requests send. It also pays for whatever
  extra reading the model does to answer; that second cost is not measured.
- On the contrast set (UI, docs and CI pull requests) the triggers fired on 2 % of files.
- Each question is a hypothesis about what the model misses. Without a replay, a question that never
  finds a bug still costs on every batch that fires it.

## Reopen conditions in full

- A replay of the field-run pull requests (#478, #479, #482, #483) with these questions on finds no
  more of their real Medium+ bugs than the same engine without them. Then remove the questions that
  found none.
- Or the batches that fire cost more than the field run's per-batch average by a margin the owner sets
  before the replay (proposed: 25 %) without a confirmed finding to show for it.
- Or the firing rate on a repository's pull requests of the kind the contrast set represents (UI,
  docs, CI) climbs well above the 2 % of files measured here (proposed: above 20 %). Then tighten the
  trigger that fires.

## Known trigger misses, with their examples

- `read-error-as-empty`: a write-less config loader that falls back to defaults is deliberately not
  asked.
- `stale-write-back` misses the upgrade that produced #478's first bug (`upgradeDefaultColor`, commit
  `07a47af`): the write and the remembered value are not within its window of added lines.
- `bounded-wait` also ignores UI timing words, so a wait in a component is not asked about.
- `destructive-step` sees only calls it has a name for, and a clear call only within three added lines
  of a loop header.

## Non-goals

- Questions for patterns the field run did not show (CSS cascade, risk ordering), and the engine bug
  about merges from the base branch (items 6 to 8 of the field run's improvement list).
- Reading unchanged code in the triggers, or calling the model to classify a file.
- Changing batching, budgets or the number of calls.
- Verifying an answer: the engine checks that cited lines exist, not that the answer is true.

## Depth: investigation requested by the model, admitted by the engine (designed, not built)

### Why depth was needed (field benchmark of 2026-10-31)

Wachiman's review is broad by construction: the engine splits the diff into batches and every file is
read. On five real pull requests that breadth produced 17 valid findings for $3.28, while a
depth-first competitor produced 7 for $7.68 and still caught the most serious user-facing bug on four
of the five. Those bugs were not in files Wachiman skipped; they were in questions it never asked
("what does the existing path do before it drags this copy?"), whose answers lived in unchanged files
outside the diff ([field benchmark](https://github.com/niway-dev/wachiman-benchmarks/blob/main/2026-10-31/README.md),
[critique](2026-10-31-sol-critique-risk-map-and-depth.md)).

### The design

Judgement and execution are split. The engine gathers evidence before the batch runs (candidates with
provenance and status, never a verdict). The model judges inside its batch and may return
`needs_investigation` with one concrete question, its premises and candidate files; it never decides
dollars, tools, turn counts or further calls. The engine admits work under a finite, visible policy: a
separate reserve that cannot touch the coverage budget, a maximum number of admitted questions per
review, no recursion. What is not admitted stays in the review as an open contract with its reason.
Admission was to start in observation mode: requests logged and measured before any extra call is
made. The first number to watch: how many admitted investigations end in a finding the owner confirms.

Built today: the flow questions in every batch, `contracts` with the citation check, and `confidence`
per finding. Not built: `needs_investigation`, the reserve and the admission policy, including
observation mode (`src/` has no `needs_investigation`). Open contracts are listed and nothing acts on
them.

### Rejected

- **Agent-driven depth** (the competitor's model): it finds what it looks for and nothing else, its
  spend is bounded only by a timeout, it has blind spots wherever the agent did not look, and it needs
  interactive tools the model must not have.
- **Threshold-driven depth from indicators** (fan-in, key paths, churn): a score cannot understand a
  contract; uncalibrated thresholds would have called a 14-file pull request trivial and switched the
  flow question off exactly where it was needed. The owner rejected fixed thresholds until indicators
  are measured.
- **A pass over batch summaries:** re-reasoning over conclusions that already say "correct" ratifies the
  gap instead of finding it.

### Reopen when

- Observation mode shows admitted investigations rarely end in confirmed findings, or the reserve is
  never used: the split costs more than it returns.
- Or a measured indicator predicts confirmed findings well enough that gating on it beats asking
  everywhere, on pull requests the indicator was not tuned on.

### Non-goals

Automatic resolution of anything the model investigated; a persistent code index or a hosted service;
tuning thresholds from the five benchmark pull requests alone.
