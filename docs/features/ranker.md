---
title: Finding ranker
description: An optional step orders Consider findings by a third-party score and collapses the likely minor ones into "Probably minor", without dropping or re-labelling any finding.
lastVerified: 2026-12-12
paths:
  - src/ranker/rule.ts
  - src/ranker/order.ts
  - src/ranker/eligible.ts
  - src/ranker/step.ts
  - src/ranker/line.ts
  - scripts/ranker-replay.ts
  - scripts/ranker-agreement.ts
  - scripts/ranker-agreement-export.py
---

## What it does

A cheap reviewer finds as many known bugs as an expensive one but posts much that is true and minor. The
ranker, off by default, asks TypeSafe's decision model Jev to score each Consider finding, orders To consider
by that score and moves the likely minor ones to a collapsed "Probably minor (n)" sub-section with no inline
thread. Nothing is dropped, and no severity or priority word changes. Who receives the code, and on whose key,
is the [ranker service](ranker-service.md); setup is in [configuration](../configuration.md); the evidence
is in the [record](../research/2026-12-12-ranker-record.md).

## How it works

1. The step runs after the review, the verifier and memory muting (`src/engine.ts`); a muted finding is never
   sent. Only Consider findings on new code that are not about security are eligible (`isRankerEligible`).
2. Each eligible finding gets two scores, `behaves` and `importance` (0 to 4 each, probability-weighted).
   Rule R2: `s = behaves + importance` (0 to 8); findings are ordered by `rank(s) + rank(confidence)`, with
   average ranks for ties and ties keeping the model's order (`src/ranker/rule.ts`, `order.ts`).
3. A scored finding with `s` below `MINOR_THRESHOLD` (5.1) goes to "Probably minor". Unscored findings are
   ordered after the scored main findings and stay in To consider. A finding that moves up is posted like
   any re-review finding.
4. Minor rows are numbered after the main rows in one sequence. Each shows the first paragraph of the model's
   body, plus the one-line priority and Track record of a threadless row; it may show a Should, since the
   ranker changes no word. The rest of the body and the evidence stay in the result JSON and the local report,
   whose `src/sinks/markdown.ts` adds a "Probably minor" group after the main group with full bodies.
5. The To consider heading counts every Consider finding, minor included, as the glance line does.
6. Size fitting makes one exception to the [review comment](review-comment.md) drop order, which never
   shrinks threadless rows of slot 6: after slots 12, 11, 13, 13a, 14, 10 and 9, minor rows first lose their
   paragraph and Track record and become one line each (number, location, title, priority word), then a count
   naming the result JSON, before any main To consider row is touched (`minorOneLine`, `minorCount` in
   `src/review-format/render.ts`). The eight-row collapse counts only main rows; the 422 "Details of each
   finding" lists minor rows in the same collapsed section with their number and first paragraph, not among
   the main details. Reachable only on reviews too large for GitHub's comment.
7. Run details carry one line with the status (`src/ranker/line.ts`): `ran`, `none` (nothing eligible),
   `no-key`, `partial` (with the unscored count) or `failed`.

## Contracts

- **The ranker drops nothing:** results with and without it hold the same set of findings; only the order,
  the section and the added `ranker` fields differ. Blocker, Fix, Info, pre-existing and security-topic
  findings are never sent and never move.
- **Off, or nothing to do, changes nothing:** off, no key, no eligible finding, or every call failing leaves
  the comment and the local report byte-identical to a run without it, apart from one Run details line and,
  when calls were sent and failed, their estimated cost in the run cost. A failed call leaves its finding
  unscored and visible in To consider.
- **Stored per scored finding:** both scores, the rule name and the prompt version, plus the section; the run
  holds `execution.ranker` (status, calls, unscored count, tokens, dollars). The `/2` schema change is additive
  and optional, absent when the ranker is off; `/1` output drops every ranker field and keeps only the order
  (`src/formats.ts`).

## Decisions

- **Collapse, never hide.** An earlier experiment set the direction: findings are never dropped or capped,
  and a cheap second pass moves the likely minor ones to their own section; the inline threads are the noise a
  developer feels. *Rejected:* hiding or dropping the bottom (at a 30% cut it hid 4 of the 34 audited real
  defects and 3 High golden bugs on the Opus arm; a collapsed section costs one click); a per-PR percentile cut
  (it always moves findings, even when all are real, and the benchmark never measured a per-PR rule).
- **Only Consider is scored.** Every golden that a 30% cut hid had been filed `consider`; severity is constant
  inside Consider, so `importance` asks exactly "runtime defect or minor". *Rejected:* scoring Blocker and Fix
  (no hidden golden was Blocker or Fix, and collapsing one would break the
  [repository memory](repository-memory.md#contracts) rule that nothing serious is set aside by a cheap
  signal).
- **Jev with rule R2, an absolute threshold.** The threshold is a constant set from a replay of the benchmark's
  cached answers and linked to its report ([agreement note](../research/2026-12-04-jev-ranker-agreement.md)),
  not a per-PR percentile; it is tied to Jev's model and prompt version. *Rejected:* rule R1, `behaves` only
  (more gain against Martian goldens, which include typos and dead code; against runtime-defect labels R2 is
  better, and that is the question "Probably minor" asks; R1 stays measurable from stored scores); a Claude
  scorer, Haiku (similar separation at about twenty times the cost per pull request, and it needs a tool
  session); Jev as a verifier (the [verifier](verify.md) keeps the role that drops findings on a strong
  model; Jev only orders and sections). *Reopen when:* a planted or confirmed bug lands in "Probably minor"
  on demo-shop or field reviews more often than the replay predicted; Jev's repeat calls move a finding's
  section between two runs of one head more than one time in ten; a Claude model reaches the same separation at
  a comparable price inside the review call; or a new Jev model or prompt ships (a new replay first).
- **A collapsed finding's answers come from counted outcomes, not replies.** It has no thread, so its answers
  are the local verdict, the loop's probably-fixed settling, planted bugs on demo-shop runs and, once it ships,
  the blind sample of `calibrate --judge`, which keeps drawing collapsed findings (designed, not built:
  [record](../research/2026-12-12-ranker-record.md#designed-not-built-the-calibrate-half)). The
  [finding priority](finding-priority.md) trial keeps them in every denominator, split by section; the section
  is not a key of the calibration table, because where a row is shown changes neither severity, confidence nor
  whether action was warranted. `memory report` shows `section: minor` as its own row
  (`src/memory/report.ts`). *Reopen when:* the blind sample or the counted outcomes show "Probably minor"
  findings warranting action at a rate close to the main section's.
- **The section is per run, never sticky.** The engine cannot match a finding to an earlier push's thread, so
  a finding below the threshold gets a row and no new thread, and an earlier thread is left as it was.

## Gotchas

- A section can change between pushes: a finding that moves below the threshold can show both an earlier
  thread and a "Probably minor" row; the engine keeps no finding ledger in CI to prevent it.
- A heading that counted main rows only read "To consider (0)" above "Probably minor (3)" on the first real
  ranked review (wachiman pull request 388), hence the full count.
- A CI-only repository produces few counted outcomes (they come from local runs): its reopen conditions are
  checked on demo-shop runs and the blind sample.
- The order of To consider depends on a third-party model when the ranker runs; the priority trial compares
  words and both its arms get the same order.
