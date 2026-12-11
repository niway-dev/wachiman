# Bounded local execution: the record

This page keeps the motivating evidence, the status, the unrun pilot and the open owner questions behind
[bounded local execution](../features/exec.md#decisions). The operational page is
[docs/exec.md](../exec.md).

## Status

Proposed on 2026-12-06; the owner's acceptance was recorded as pending. It ships in 2.0.0-beta.2
(`src/local.ts`, `src/exec/`), and the version 2 beta lists `--exec` among the capabilities that stay off
([repository settings record](2026-12-12-repository-settings-record.md#what-version-2-turns-on-and-what-stays-off)).
When written it narrowed the [review loop](../features/review-loop.md#decisions) contract "never edits code,
runs no tests" to "any command a review runs, runs in its snapshot copy", and applied the
[consent rule](../features/local-review.md#decisions), which had been designed for a tooling check that is
not built.

## Evidence

In the held-out reviews that motivated this, several reviewers read the whole file and none ran it; five
lines in `bun -e` reproduce the defect in under a second. The kinds of defect: how a parser treats two adjacent
delimiters, whether a regular expression accepts an input, where a state machine loops.

## Pilot: designed, not run

The design's first reopen condition is a pilot on held-out reviews: reproduce the known case and at least one
new defect, with no false positive. Nothing in the tree records that it ran. The arguments and the settings
are tested against a stub binary only; a full paid run has not been made.

## Status unclear (owner to confirm)

1. **Acceptance.** The decision says "proposed, acceptance pending", but `--exec` ships and the version 2
   beta names it as staying off. Treat it as accepted and experimental?
2. **Joining through `WACHIMAN_LENSES`.** The design said `repro` is "joined by `--exec` or
   `WACHIMAN_LENSES=all+repro`". In the code the variable alone runs the unit without commands
   (`src/engine.ts`), and `--exec` with `WACHIMAN_LENSES=0` adds no unit (`src/lenses.ts`). The feature doc
   states the code; is the variable path meant to exist?
