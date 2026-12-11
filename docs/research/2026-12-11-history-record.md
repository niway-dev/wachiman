# Local review history: the record behind the decisions

This page keeps the reasoning and the rejected options behind [local review history](../features/history.md)
and [finding tracking](../features/finding-tracking.md), close to the design of 2026-11-05. How other
tools track a finding is in [prior art](2026-12-11-prior-art-behind-shipped-features.md#how-other-tools-track-a-finding-across-runs).

## A second run at the same head adds a file

The question was whether a run at the same head as the previous run replaces it or adds a second file.

- (a) Add a second file: every run is a fact; two runs at one head are two samples of the reviewer's
  consistency.
- (b) Replace: one file per head, the latest wins, the directory stays small.
- Against (a): a developer who re-runs after a `stop: quota` gets two files for one commit, and the
  listing's run count inflates.

Chosen: (a). The second sample is exactly the data that shows a finding that comes and goes on
unchanged code (`not-repeated` at the same head). The listing shows the head once with its run count.
Retention bounds the directory.

## What `not-repeated` measures

`not-repeated` is the honest name for a reviewer that stopped mentioning unchanged code. It is also
the first local measure of the reviewer's consistency on unchanged code: the number that shows how
often the same reviewer, on the same code, does not say the same thing again.

## The verdict vocabulary

The developer's verdict reuses the words [precision](../precision.md) uses for GitHub verdicts
(`correct`, `partial`, `wrong`, counted with `unjudged`), so a local count stays comparable with the
GitHub one. Rejected: a `--reject` flag with its own words. The repository already had a verdict
vocabulary and a counter; a second vocabulary for the same judgement would make a local count
incomparable with the GitHub one. Cost of the chosen design: one command, one append-only file, one
column in the listing. The words `intentional` and `not-important` were added later for
[`memory report`](../cli.md#memory); the first three still count as precision counts them.

## The history file format

The run file format is internal and versioned (`wachiman.history-run/1`). Rejected: a public JSON
Schema for it. That is a compatibility promise for a file only this engine reads; the embedded
`ReviewResult` already has one, and any reader of `wachiman.review-result/1` can read a run file's
`result`. A change to the line-hash or title-key rule is a `/2` of the history format, because the
tools surveyed say their own hash "is subject to change at any time" and none publishes it as a stable
contract. The design said `/1` files would then be moved aside, not migrated, and that retention makes
that cheap. The code today skips a file of another version and leaves it in place (`src/history/store.ts`).

## Why GitHub mode has no history

GitHub mode never reads or writes the history, by construction: `review()` never constructs the store.
Three reasons: GitHub has its own state (the signed marker, the threads, the compare API); a runner's
home directory is discarded after the job, so a history would be lost anyway; and a history on CI
would duplicate what the pull request already shows.

## What matching does not cover

Matching never crosses files or repositories. A function extracted into another module is a
`probably-fixed` in the old file and a `new` in the other. Also out of scope at design time: a model
call to decide whether two findings are the same (the owner asked for deterministic matching only),
a local incremental review that skips files based on the history, suppressing findings from verdicts,
export or sync between machines, a shared team history, and a GUI or web page over the history
(`history --json` is the seam for one).
