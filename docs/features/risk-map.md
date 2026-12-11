---
title: Risk map
description: The level, checked facts, places that need a person and files to read first that every review carries, with a level the engine computes and the model never states.
lastVerified: 2026-12-12
paths:
  - src/risk.ts
---

## What it does

Every review carries a risk map: a level (`low`, `medium` or `high`), the facts behind it, up to
three places where a person's judgement is needed, and up to five files to read first. Few
developers write down how dangerous a finished change is, and Wachiman has just read the whole
change, so it leaves that in the pull request (the owner's direction behind issue #170). The map
informs; it decides nothing.

## How it works

1. Each batch call the review already makes may return two optional arrays (asked for in the risk
   paragraph of the batch prompt, `src/prompt-v2.ts`): `risk_facts`, each a kind from a closed
   list, a path, a line and one sentence; and `judgement`, places a person must decide, kinds
   `direction`, `pattern-others-will-copy` or `tradeoff`. Malformed items are ignored, never guessed at.
2. Fact kinds and the level each sets (`KIND_LEVEL`): `data-migration` (stored data or its shape),
   `irreversible` (deletes data or sends something outside), `auth`, `money` are high;
   `concurrency`, `public-contract` (a shape something outside this change consumes),
   `config-or-ci` are medium; `dependency` is low unless a path rule raises its file.
3. `buildRiskMap` (pure, no I/O) anchors each fact and judgement item, drops duplicates, sorts facts
   most severe first and keeps at most three judgement items. The run log counts dropped items.
4. The level is the highest of each file's path level and each kept fact's level. A file's path
   level comes from the repository's [path rules](repository-settings.md) when one matches
   (`critical` and `high` give high, `medium` gives medium); otherwise from the built-in heuristic
   `riskScore` (`RISK_RULES`, the scores that also order batches): weight 8 or more is high, 6 or
   more is medium. Files not reviewed turn the level into a floor ("at least").
5. "Read first": files with facts first (most severe), then by `riskScore`, then by changed lines,
   then by path; at most five.
6. Rendering: the terminal and Markdown sinks print the map as a block (`renderRiskMap`); a change
   with no facts, no judgement and no risky path gets two lines, the level and "Read first". On
   GitHub the review comment's slot renderer (`src/review-format/`) shows it as the Risk, Needs a person and Read first
   rows of the glance table and a Risk facts section; files matched by path rules list at most 20
   before "and N more". When the body is too long, Risk facts is never dropped as a section: it is
   cut last, down to the first fact, which sets the level. A review of one push says "This push only."

## Contracts

- **The model never states a level.** The batch prompt says "Do not state a risk level"; the level
  is computed from path rules and facts by `buildRiskMap`, and its rules are unit-tested.
- **Facts are anchored like `contracts` lines, not like findings:** a fact is kept only if its path
  is in the review and its line exists at the head. It may point at a line outside the diff.
- **Findings never change the level.** The level describes the change; findings describe defects.
- **Not a verdict:** the map approves nothing, blocks nothing, requires no reviewer, sets no check
  status and has no tie to branch protection. [PR Confidence](pr-confidence.md) reads the map to
  cap its grade; the map itself stays no verdict.
- **Result format:** an optional `riskMap` field of result `/2`; `toResultV1` leaves it out of `/1`.
- **Distributed-repo runs:** a fact's own path must still be in the review; a sibling reference
  (`member@sha:path:line`) inside its sentence is checked like a finding's and replaced when it
  fails (`settleModelText`, `src/sibling-references.ts`).

## Decisions

- **The level is a rule over checked facts.** A rule can be read, tested and corrected.
  *Rejected:* the model picks the level or a score (cheapest, but not reproducible, untestable, and
  the one published attempt at model-assigned severity found it near random); path rules only
  (deterministic, but a migration or permission change in an unlisted path reads low, and the
  heuristic was written for one consumer); a number 1-5 (hides its reasons and invites thresholds
  that turn it into a gate). Prior art: [record](../research/2026-12-12-risk-map-and-ask-record.md#risk-map-prior-art).
  *Reopen when:* over 50 reviewed pull requests on consumer repositories, more than 60% get the
  same level (the rule does not discriminate); or the operator marks risk facts wrong more often
  than findings.
- **Facts come from the batch calls already made.** No extra call, no extra cost. *Rejected for
  now:* a separate call that writes the map (it sees the whole change at once but adds cost to
  every review); it is the fallback if facts in the batch schema hurt findings. *Reopen when:* a
  Martian run with facts in the batch schema falls outside the baseline spread
  ([not yet run](../research/2026-12-12-risk-map-and-ask-record.md#open-the-martian-run)); then move
  the facts to one separate capped call.
- **"Read first" is in every review** (owner, 2026-11-11: telling the person where to look is the
  fixed part). A trivial change's review grows by two lines; that is the accepted cost, and a
  one-line change still gets no block of text. *Rejected:* a map only when there are facts (the
  fixed part would vanish on most small changes). *Reopen when:* (proposed) readers report the two
  lines as noise on trivial changes.
- **A push review's map covers that push and says so.** The whole-change map is in the last full
  review. *Rejected:* keeping facts per file in the review marker and recomputing the whole-PR
  level on every push (state and complexity for a figure the full review already gives).
  *Reopen when:* (proposed) readers act on a push-only level as if it were the whole change's.

## Gotchas

- `HIGH_PATH_WEIGHT` (8), `MEDIUM_PATH_WEIGHT` (6) and `KIND_LEVEL` are uncalibrated defaults;
  calibration on merged pull requests is still open
  ([record](../research/2026-12-12-risk-map-and-ask-record.md#calibration-status)). Change them
  together with their tests. `src/fidelity/grade.ts` keeps a copy of `KIND_LEVEL` that a test
  keeps in step.
- The built-in heuristic (`RISK_RULES`) was written for one consumer; a repository whose paths it
  misreads should declare path rules, which replace it for matched files.
