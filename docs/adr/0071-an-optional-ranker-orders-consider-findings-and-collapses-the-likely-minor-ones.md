# ADR 0071: An optional ranker orders Consider findings and collapses the likely minor ones

- **Status:** accepted 2026-12-04 by the owner. Implemented (the ranker is wired and off by default). Design: [Jev finding ranker](../specs/2026-12-04-jev-finding-ranker-design.md).
  Tracker: [NIW2-951](https://linear.app/niway/issue/NIW2-951). Applies
  [ADR 0064](0064-new-review-behavior-is-opt-in-per-repository-and-off-by-default.md) (opt-in, off by
  default; local reviews ignore the file, a named exception in ADR 0072) and [repository settings](../features/repository-settings.md) (read at
  the base commit). It follows the limit of
  [repository memory](../features/repository-memory.md)
  (only Consider and Info can be set aside, never security). Once implemented, it amends the trial rule of
  [finding priority](../features/finding-priority.md) that "the order of findings is unchanged", for Consider findings
  only (the order inside To consider changes when the ranker runs), and, in the [comment layout spec](../specs/2026-11-14-review-comment-layout-design.md), decision 5,
  size fitting, slot 6 (the eight-row collapse counts only the main rows, and a "Probably minor" sub-section is added) and the 422 "Details of each finding" paragraph ("Probably minor" rows are not repeated there), and
  the [review comment](../features/review-comment.md) decision "Fixed slots, a named drop order", which states size fitting in brief (Consequences).
- **Date:** 2026-12-04

## Context

A cheap reviewer (Haiku 5.5 high) finds as many known bugs as Opus on the Martian benchmark, but only
26% of what it posts matches one. Most of the rest is not wrong: of 85 audited judge false positives, 2
were wrong, 34 were real defects missing from the golden list, 47 were true but minor and 2 could
not be verified
(wachiman-benchmarks `martian/analysis/2026-11-11-scorer/audit/README.md`). An earlier experiment set
the direction: findings are never dropped or capped, and a cheap second pass moves the likely minor
ones to a section of their own (same folder, `README.md`).

Jev, TypeSafe's decision model, scores one finding plus the code around it for about 1,600 input
tokens. Ranked together with severity, its scores separate golden findings from judge false positives
better than severity alone on 9 of 9 held-out runs and on a second set of 10 non-Martian pull requests
(niway-dev/wachiman-benchmarks#65, `2026-12-04-jev-router/noise-filter/`). In the audited arms, every golden
that a 30% cut hid had been filed `consider` by the reviewer (on Opus high, 19 of 117 goldens at the R2
cut).

## Decision

1. An optional ranker step runs after the review, the verifier and memory muting; a muted finding is
   never sent. It scores only Consider findings
   on new code. Blocker, Fix, Info, pre-existing and security-topic findings are never sent and never
   move.
2. A scored Consider finding below an absolute threshold moves to a collapsed "Probably minor (n)"
   section inside To consider. It has no inline thread, is numbered after the main rows in the same sequence, and stays in the result JSON
   and the local report. The ranker drops nothing, changes no severity and changes no priority word.
3. The threshold is a constant on the score, set from a replay of the benchmark's cached answers and
   linked to its report. It is not a per-PR percentile.
4. The first ranker is Jev with rule R2: the score is `behaves + importance`, and findings are ordered by
   the rank of that score plus the rank of confidence. Both scores, the rule name and the prompt version
   are stored for each scored finding.
5. A finding whose call failed stays unscored and visible in To consider. A ranker that could not run
   leaves the review as it would be without it, apart from one Run details line and, when calls were
   sent and failed, their estimated cost in the run cost.
6. The setting is `ranker` (`off` or `jev`). In CI it is read like `mode`: workflow input or
   environment first, then `.wachiman.yml` at the base commit, then `off`. Locally the file is ignored
   ([ADR 0072](0072-a-third-party-scoring-service-receives-code-only-with-the-consumers-own-key.md) decision 3).
7. A collapsed finding has no thread, so its answers come from the outcomes the engine already counts
   (the local verdict and the loop's probably-fixed settling), from the blind sample of
   `calibrate --judge` once that command ships, which keeps drawing collapsed findings, and from planted bugs on demo-shop runs.
   The priority trial of [finding priority](../features/finding-priority.md) keeps them in every denominator and splits each cell by section. The
   section is not a key of the calibration table.
8. The section is decided per run and is never sticky. The engine cannot match a finding to an earlier
   push's thread, so a finding below the threshold gets a row and no new thread, and any earlier thread
   is left as it was.

## Alternatives rejected

- **Hide or drop the bottom findings.** The hidden part holds real defects: at a 30% cut, 4 of the 34
  audited real defects and 3 High golden bugs on the Opus arm. A collapsed section costs one click.
- **A per-PR percentile cut.** It always moves findings, even on a pull request where all of them are
  real. The benchmark never measured a per-PR rule.
- **Score Blocker and Fix too.** No hidden golden was Blocker or Fix, and collapsing one would break the
  rule [repository memory](../features/repository-memory.md) states for memory: nothing serious is set aside by a cheap signal.
- **Rule R1 (`behaves` only).** It gained more against Martian goldens (+0.066 against +0.047), which
  include typos and dead code. Against "runtime defect" labels R2 is better (0.898 against 0.827), and that
  is the question a "Probably minor" section asks. R1 can be measured later from the stored scores.
- **A Claude scorer (Haiku).** It separates serious from minor findings about as well (AUC 0.825 on
  audited labels) but costs about twenty times more per pull request and needs a tool session.
- **Use Jev as a verifier.** The verifier spec keeps the role that drops findings on a strong model.
  Jev only orders and sections.

## Consequences

- The order of To consider findings depends on a third-party model when the ranker runs. Results JSON
  from runs with and without it hold the same set of findings. Their order differs, and so do the
  section and the added `ranker` fields, which are absent when the ranker is off. The `/2` schema change
  is additive and optional.
- A new comment sub-section. Each row shows the first paragraph of the model's body, since it has no
  thread. This is an exception to the layout spec's size fitting, which never shrinks threadless rows
  of slot 6: "Probably minor" rows lose their paragraph and Track record, become one line each
  (number, location, title, priority word), then become a count, before the main rows of
  To consider are touched. The main section's threadless rows keep the old rule.
- A section can change between pushes. A finding that moves below the threshold can show both an
  earlier thread and a "Probably minor" row; the engine keeps no finding ledger in CI to prevent it.
- The calibrated threshold is tied to Jev's model and prompt version. A new model or prompt needs a new
  replay before its threshold changes.
- The priority trial ([finding priority](../features/finding-priority.md)) keeps comparing words. Both of its arms get the same Jev order.

## Non-goals

- Learning the threshold from developer replies.
- Ranking files or routing pull requests.
- A hosted ranker (see [ADR 0072](0072-a-third-party-scoring-service-receives-code-only-with-the-consumers-own-key.md)).

## Reopen when

- On demo-shop or field reviews, a planted or confirmed bug lands in "Probably minor" more often than
  the replay predicted; or
- the blind sample, or the counted outcomes, show "Probably minor" findings warranting action at a
  rate close to the main section's; or
- Jev's repeat calls disagree enough that the same finding changes section between two runs of one head
  more than one time in ten; or
- a Claude model reaches the same separation at a comparable price inside the review call itself.
