---
title: Finding priority
description: Each finding carries a priority word (Must, Should, Could, FYI) and a rank that the engine derives from severity, confidence and topic through a versioned calibration table; the model never picks either.
lastVerified: 2026-12-12
paths:
  - src/priority.ts
---

## What it does

Every finding opens with a priority word that says how much it matters, apart from how sure the
model is: **Must** (a change is requested before merge), **Should** (a change is expected; answer if
you disagree), **Could** (worth a look; change on the merits) or **FYI** (context, no code
decision). Every finding is still read and answered whatever its word; the author decides on the
merits. The reader-facing rules are in [reviews](../reviews.md#the-priority-word). Layer 1 is built:
table v1 of seeds, the floors, the Priority and Track record rows, the counts and the trial. The
calibration command and the prompt test are designed, not built
([record](../research/2026-12-12-finding-priority-record.md#designed-not-built)).

## How it works

1. After verification, `priorityOf` (`src/verify.ts` calls it) looks up the finding's cell in
   `TABLE_V1`, keyed by severity × confidence. A finding with no confidence uses the medium cell, for floors too.

   | Severity | high | medium | low |
   | --- | --- | --- | --- |
   | Blocker | Must | Must | Could |
   | Fix | Should | Should | Could |
   | Consider | Should | Could | Could |
   | Info | FYI | FYI | FYI |

2. Floors then apply in order: a low-confidence Blocker or Fix (posted as a question) is at most
   Could; Info is FYI; any other Blocker is Must; any other Fix on a defect topic (bug, security,
   perf) is at least Should. A cell can raise a word above its floor, never lower it.
3. The rank (0-100) is the cell's rank, or the seed rank of the word a floor moved it to (Must 90,
   Should 70, Could 40, FYI 10). It is stored, never displayed, orders nothing and gates nothing.
4. Each cell carries its provenance (`seed`, or `calibrated` with counts, model and prompt version).
   In v1 every cell is a seed, so the Track record row reads `no record yet · seed` for every
   finding.
5. The inline finding table shows a Priority row first under the title (word, gloss, and
   `· Pre-existing` as an origin badge), Severity without a tier word, and the Track record row
   last. A finding with no inline thread (Info, Pre-existing, Inconclusive, outside the diff) shows
   the word on its line in the body; the Track record text appears only in inline tables and under
   "Probably minor" (`render.ts`). The glance Findings row ends with the counts
   by word, zeros left out (`src/review-format/render.ts`); the layout is in
   [review comment](review-comment.md).

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `WACHIMAN_PRIORITY_TRIAL=1` | off | Environment flag; only the exact value `1` turns it on. Pull request reviews only, never `wachiman local` | A/B of the word. `armFor` picks the arm from the parity of the first byte of `sha256("<repo>#<number>")`: even is `word` (today's Important/Nit/Pre-existing in the Severity cell), odd is `priority`. A push never changes it and nothing is stored to pick it. Pull request reviews only; off, every review shows the priority and records no `arm` ([configuration](../configuration.md)). In the `word` arm `priority` and `rank` are still computed and stored in result `/2` for the comparison (`src/verify.ts`) | After at least two weeks of the trial and the A/B read |

## Contracts

- Result `/2` adds optional `priority`, `rank` and, while the trial runs, `arm`. `tier` stays,
  computed as before and deprecated, until `/3` removes it. `/1` drops `priority`, `rank` and `arm`;
  the schema change is additive, as `riskMap` and `fidelity` were (`src/formats.ts`).
- The model never supplies, and never reads, the priority: `legacyFindingComment` rebuilds the
  one-line label from a posted table, so the Priority and Track record rows never reach a prompt.
- The review loop's stop rule reads severity, not priority. The priority changes no loop budget,
  drops or caps no finding, changes nothing the model is asked to find, and adds no model call.
  Rounds and author effort are measured in the trial, not assumed.

## Decisions

- **The engine derives the word; the model never picks it.** The same reasoning as the
  [risk map](risk-map.md#decisions) level: a model-picked level is not repeatable, and a number
  turned into a threshold becomes a gate. *Rejected:* a model-assigned score or level, which would
  also look precise without being so. *Reopen when:* on held-out repositories or a later model, the
  words predict blind judgements no better than confidence alone; then show confidence and severity
  without a derived word.
- **Four words replace Important/Nit as the headline.** Two words cannot say "almost always fixed,
  not blocking", and "Nit" told readers to skip findings authors fix almost always. *Rejected:*
  keeping Important/Nit. *Reopen when:* after two calibrations the words separate outcomes no better
  than severity alone (Should not at least 15 points above Could in fixed %).
- **The table is versioned data with provenance, seeded by hand.** Seeds are chosen, not fitted:
  a fix rate measures compliance (Consider at medium confidence was fixed 71% and is still Could).
  *Rejected:* a fixed four-word mapping in code, which goes stale silently when the model, prompt
  or repository changes; ranking by fix rate alone, because agent authors fix almost everything.
  *Reopen when:* agent and owner outcomes disagree so much per cell that one table cannot serve
  both.
- **Floors win over any rate.** A rare severe defect must never rank under a frequent cleanup.
  *Rejected:* a pure cell average, which hides the stakes. *Reopen when:* (proposed) a calibrated
  table needs to lower a floored cell.
- **A table is frozen for its release.** A table that moved mid-release would let the label confirm
  itself (higher word, more fixes, higher word). *Rejected:* recalibrating on every run. *Reopen
  when:* (proposed) outcomes accumulate fast enough that a release-long freeze leaves cells stale.
- **No repository's rates appear in another project's review.** The sample behind the seeds came
  from one private repository; it justifies the seeds and is never printed. *Rejected:* showing the
  sample's rates as a Track record. *Reopen when:* (proposed) a table is calibrated on public
  repositories whose outcomes can be shown.
- **Pre-existing is an origin badge beside the priority, never a priority.** It keeps the one stated
  reason for the old word (a bug the PR did not introduce is not the author's fault) without hiding
  its severity. *Rejected:* a third word that replaces the priority. *Reopen when:* (proposed)
  readers act on pre-existing findings as if they were the author's.
- **`tier` stays in `/2`, deprecated.** `/2` consumers keep working; removing a field is a
  deliberate wire change. *Rejected:* dropping `tier` in `/2`. *Reopen when:* a consumer needs
  `tier` removed before `/3`.
- **Prompt recalibration (Fix versus Consider) is a separate, measured layer.** On its own it still
  trusts the model's severity. *Rejected:* changing the prompt instead of deriving a word. *Reopen
  when:* (proposed) the benchmark shows the prompt change alone separates outcomes.

## Gotchas

- The trial's arm is a deterministic hash, not a random draw: the same PR always lands in the
  same arm, and adding the repository to the key keeps two repositories from moving together.
- The opt-in ranker reorders Consider findings and collapses the likely minor ones; the trial
  keeps every finding in its denominators, and both arms get the same order.
- A result written before `priority` existed gets one from `priorityOf` when rendered
  (`src/review-format/view.ts`).
- Info opens no inline thread: a thread per Info adds noise without a decision.
