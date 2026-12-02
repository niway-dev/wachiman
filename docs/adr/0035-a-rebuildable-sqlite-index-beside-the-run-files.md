# ADR 0035: A rebuildable SQLite index beside the history run files

- **Status:** Accepted (proposed 2026-11-11; accepted in code). Implemented in `src/store/` (slice 3, #189). Builds on
  [an opt-in on-laptop review history with deterministic finding tracking](0020-an-opt-in-on-laptop-review-history-with-deterministic-finding-tracking.md)
  without changing it: the run files stay the record. Reuses
  [distribution and trust](0001-distribution-and-trust.md) (no hosted service) and
  [TypeScript on Bun with zero dependencies](0002-typescript-on-bun-zero-dependencies.md) (no libraries unless the owner asks; the engine has none).
- **Date:** 2026-11-11
- **Spec:** [PR Confidence, a review loop and a local store](../specs/2026-11-11-pr-confidence-review-loop-and-local-store-design.md)
- **Issue:** #181
- **Numbering:** see ADR 0033.

## Context

The owner wants to see, on the laptop, what the reviews cost, how many findings they captured,
how the loop behaves and how the PR Confidence trial is going. The local history (ADR 0020) holds
one immutable file per run and rebuilds state by replaying them. That is right for one
repository's listing and slow and awkward for questions across repositories and time.

ADR 0020 rejected "an index file updated on every run" because it is one corruptible file that
every command depends on.

## Decision

1. A SQLite index is built by replaying the history run files, using Bun's built-in SQLite.
2. The run files and `verdicts.jsonl` stay the only record. The index holds nothing that cannot
   be rebuilt from them.
3. No command that exists today depends on the index. `wachiman history` keeps replaying files.
4. A missing, outdated or unreadable index is rebuilt, never repaired.
5. `wachiman dashboard` reads the index and writes a static local page, with `--json` for the
   same figures. No server.

## Alternatives rejected

- **SQLite as the record, replacing the run files.** It is the corruptible single file ADR 0020
  rejected, and it gives up files a developer can read and delete by hand.
- **No index; replay on every dashboard call.** Fine for one repository, and it turns every
  cross-repository question into reading every run file.
- **A Python script with its own database.** Outside the product it would be the natural choice.
  Inside it, it adds a runtime the package does not install and a second reader of the run format.
- **A hosted dashboard.** ADR 0001 excludes a hosted service.

## Consequences

- Two readers of the run format exist in the same codebase: the replay and the indexer. They
  share the types.
- The index is one file for all repositories, so the dashboard can compare them. Deleting it
  loses nothing.
- GitHub-side reviews are not in the local history (ADR 0020 decision 1). Their spend is the
  subject of the usage dashboard spec, which is not implemented; one view of both is left open.

## Non-goals

- A query language or a public schema for the index.
- Sending any figure anywhere. (ADR 0039 adds a read of the GitHub-side ledger; it still sends nothing.)
- Enforcing a spend limit. That is issue #122 and pull request #129.

## Reopen when

- Rebuilding the index takes long enough on real histories that it must be updated in place.
- The owner wants one dashboard for laptop and GitHub reviews: that needs the usage line of the
  usage dashboard spec.
- Bun's built-in SQLite changes in a way the version pin cannot absorb.

## Amendment 2026-12-02

**Status:** proposed; takes effect with the release that ships stage 1 of the usage log ([design](../specs/2026-12-02-local-usage-log-design.md)), with [ADR 0066](0066-the-usage-log-is-always-on-and-stays-on-the-machine.md).
Decision 2 said the run files and `verdicts.jsonl` are the only record. The always-on usage log
(`usage.sqlite`) is a second record, of figures the run files never held (per-call tokens, cost,
duration, the run's target and size). It is not part of this index and is never rebuilt; this index
stays a cache of the run files.
